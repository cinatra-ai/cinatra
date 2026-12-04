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
      dropped: 0,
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
    expect(result).toEqual({ ok: true, dropped: 0, members: [{ ref: "k-1", owner: "Only label" }] });
  });

  it("matches keys trimmed and leaves the member's key as it wrote it unless the map names it", async () => {
    const bind = await loadBind();
    const result = bind([{ ref: " k-1 " }], [{ id: "k-1", slot: "s", label: "l" }], OPTIONS);
    expect(result).toEqual({ ok: true, dropped: 0, members: [{ ref: " k-1 ", slot: "s", owner: "l" }] });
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

describe("bindListByKey — dropWhenBlank", () => {
  it("leaves out authority entries whose named field is blank and answers their number", async () => {
    const bind = await loadBind();
    const result = bind(
      [{ ref: "k-3" }, { ref: "k-1" }],
      [
        { id: "k-1", slot: "a", label: "A" },
        { id: "k-2", slot: "  ", label: "B" },
        { id: "k-3", slot: "c", label: "C" },
        { id: "k-4", label: "D" },
      ],
      { ...OPTIONS, dropWhenBlank: ["slot"] },
    );
    expect(result).toEqual({
      ok: true,
      dropped: 2,
      members: [
        { ref: "k-1", slot: "a", owner: "A" },
        { ref: "k-3", slot: "c", owner: "C" },
      ],
    });
  });

  it("refuses a member for a left-out entry, naming its key and the blank field", async () => {
    const bind = await loadBind();
    const result = bind(
      [{ ref: "k-1" }, { ref: "k-2" }],
      [
        { id: "k-1", slot: "a", label: "A" },
        { id: "k-2", slot: "", label: "B" },
      ],
      { ...OPTIONS, dropWhenBlank: ["slot"] },
    );
    expect(result).toMatchObject({ ok: false, code: "member_key_unknown" });
    if (result.ok) return;
    expect(result.reason).toContain('"k-2"');
    expect(result.reason).toContain('"slot"');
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
      name: "an authority entry whose key is not a string",
      members: [{ ref: "k-1" }],
      authority: [AUTHORITY[0], { id: 2 }],
      code: "entry_key_blank",
      names: ["authority 2", '"id"'],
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
    expect(result).toMatchObject({ ok: true, dropped: 0 });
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
